import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery } from '@tanstack/react-query';
import { File } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { DriveItem } from '../drive-logic';
import {
  DrivePreviewNeedsConnectionError,
  DriveShareCancelledError,
  ensureLocalDriveFile,
  hasLocalDriveFile,
  isAbortLikeError,
  loadDriveImage,
  loadDriveText,
  resolveAvailableOfflineUri,
  resolveDriveMediaSource,
  type DriveFileDownloadProgress,
  type DriveFileVariant,
  type DriveImageResult,
  type DriveMediaSource,
  type DrivePreviewEnv,
  type DriveTextResult,
  type LocalDriveFile,
} from './drive-file-source';
import { mimeTypeForName, type DrivePreviewMetadata } from './preview-kind';

/**
 * Preview queries live under `['drive', …]`, so the shared `preview.ready` SSE handler
 * (which invalidates `['drive']`) refetches a pending display preview the moment the
 * server finishes it. Everything that reads the device first uses
 * `networkMode: 'always'`: an offline `onlineManager` must never pause a local load.
 */
export const drivePreviewQueryKeys = {
  metadata: (id: string) => ['drive', 'preview', 'metadata', id] as const,
  image: (id: string, variant: DriveFileVariant, etag: string | null) =>
    ['drive', 'preview', 'image', id, variant, etag ?? ''] as const,
  file: (id: string, etag: string | null, offline: boolean) =>
    ['drive', 'preview', 'file', id, etag ?? '', offline] as const,
  text: (id: string, etag: string | null, offline: boolean) =>
    ['drive', 'preview', 'text', id, etag ?? '', offline] as const,
};

class MetadataRequestError extends Error {
  constructor(readonly status: number) {
    super(`Couldn’t read this file’s details (HTTP ${status}).`);
  }
}

/** `GET /drive/items/{id}/metadata`: handler, ETag, truncation and media details. */
export function useDrivePreviewMetadata(
  apiClient: OutpostApiClient | null,
  item: Pick<DriveItem, 'id' | 'hidden'>,
  isOffline: boolean,
) {
  return useQuery<DrivePreviewMetadata>({
    queryKey: drivePreviewQueryKeys.metadata(item.id),
    enabled: apiClient !== null && !isOffline,
    staleTime: 30_000,
    // One retry for a dropped connection; a `4xx` answer won't change.
    retry: (failures, error) => failures < 1 && !(error instanceof MetadataRequestError && error.status < 500),
    queryFn: async ({ signal }) => {
      const res = await apiClient!.GET('/api/v1/drive/items/{id}/metadata', {
        params: { path: { id: item.id }, query: item.hidden ? { show_hidden: true } : undefined },
        signal,
      });
      if (!res.data) {
        throw new MetadataRequestError(res.response.status);
      }
      return res.data;
    },
  });
}

/**
 * Online, the ETag from `/metadata` keeps cached bytes honest, so downloads wait for it
 * (or for it to fail). Offline there is nothing to wait for.
 */
export function useMetadataGate(env: DrivePreviewEnv, apiClient: OutpostApiClient | null, item: DriveItem, isOffline: boolean) {
  const metadata = useDrivePreviewMetadata(apiClient, item, isOffline);
  // An `Available Offline` copy opens at once; it never waits on the network.
  const offlineCopy = useQuery<string | null>({
    queryKey: ['drive', 'preview', 'offline-copy', item.id],
    queryFn: () => resolveAvailableOfflineUri(env, item.id),
    networkMode: 'always',
    retry: false,
    staleTime: Infinity,
  });
  const ready =
    isOffline || apiClient === null || metadata.isSuccess || metadata.isError || typeof offlineCopy.data === 'string';
  return { metadata, ready, etag: metadata.data?.etag ?? null };
}

export function useDriveImage(
  env: DrivePreviewEnv,
  item: DriveItem,
  options: { readonly variant: DriveFileVariant; readonly etag: string | null; readonly isOffline: boolean; readonly enabled: boolean },
) {
  return useQuery<DriveImageResult>({
    queryKey: drivePreviewQueryKeys.image(item.id, options.variant, options.etag),
    enabled: options.enabled,
    networkMode: 'always',
    retry: false,
    staleTime: Infinity,
    queryFn: () => loadDriveImage(env, item, options),
    // `202`: poll on `Retry-After` as well as `preview.ready`, whichever comes first.
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? query.state.data.retryAfterMs : false),
  });
}

export function useLocalDriveFile(
  env: DrivePreviewEnv,
  item: DriveItem,
  options: { readonly etag: string | null; readonly isOffline: boolean; readonly enabled: boolean; readonly mimeType?: string | null },
) {
  return useQuery<LocalDriveFile>({
    queryKey: drivePreviewQueryKeys.file(item.id, options.etag, options.isOffline),
    enabled: options.enabled,
    networkMode: 'always',
    retry: false,
    staleTime: Infinity,
    queryFn: () => ensureLocalDriveFile(env, item, options),
  });
}

export function useDriveText(
  env: DrivePreviewEnv,
  item: DriveItem,
  options: {
    readonly etag: string | null;
    readonly isOffline: boolean;
    readonly enabled: boolean;
    readonly truncated?: boolean;
    readonly maxPreviewBytes?: number | null;
  },
) {
  return useQuery<DriveTextResult>({
    queryKey: drivePreviewQueryKeys.text(item.id, options.etag, options.isOffline),
    enabled: options.enabled,
    networkMode: 'always',
    retry: false,
    staleTime: Infinity,
    queryFn: () => loadDriveText(env, item, options),
  });
}

/**
 * Audio/video source, resolved once per opened file. Keyed outside `['drive']` on
 * purpose: a Drive invalidation must never swap the source under a playing player.
 */
export function useDriveMediaSource(env: DrivePreviewEnv, item: DriveItem, isOffline: boolean) {
  // The connection when the file opened (or on Try again), not every flicker after.
  const [openedOffline, setOpenedOffline] = useState(isOffline);
  const query = useQuery<DriveMediaSource>({
    queryKey: ['drive-preview-media', item.id, openedOffline],
    queryFn: () => resolveDriveMediaSource(env, item, { isOffline: openedOffline }),
    networkMode: 'always',
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { refetch } = query;
  const retry = useCallback(() => {
    if (openedOffline !== isOffline) {
      setOpenedOffline(isOffline);
    } else {
      void refetch();
    }
  }, [isOffline, openedOffline, refetch]);
  return { query, retry };
}

/**
 * Hands a local file to the OS preview: Quick Look on iOS (asked at runtime with
 * `File.canPreview`, never an extension list) or `ACTION_VIEW` on Android. Resolves
 * `unsupported` when nothing can show it, so the caller offers "Open in another app";
 * `failed` when the viewer exists but didn't open.
 */
export async function previewLocalFileInOs(
  uri: string,
  item: Pick<DriveItem, 'name'>,
  mimeType?: string | null,
): Promise<'previewed' | 'unsupported' | 'failed'> {
  const file = new File(uri);
  const type = mimeTypeForName(item.name, mimeType);
  const supported = await File.canPreview(file, type ? { mimeType: type } : undefined).catch(() => false);
  if (!supported) return 'unsupported';
  try {
    await File.preview(file, { title: item.name, ...(type ? { mimeType: type } : {}) });
    return 'previewed';
  } catch {
    // The viewer exists but didn't open this time: the caller offers Open again.
    return 'failed';
  }
}

export async function shareLocalFile(
  uri: string,
  item: Pick<DriveItem, 'name'>,
  mimeType?: string | null,
): Promise<boolean> {
  if (!(await Sharing.isAvailableAsync().catch(() => false))) {
    return false;
  }
  const type = mimeTypeForName(item.name, mimeType);
  await Sharing.shareAsync(uri, { dialogTitle: item.name, ...(type ? { mimeType: type } : {}) });
  return true;
}

export function describePreviewError(error: unknown): string {
  if (error instanceof DrivePreviewNeedsConnectionError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong opening this file.';
}

/** Share / Export for any preview: the local or cached copy goes to the OS share sheet, downloading on demand with progress & cancellation when uncached. */
export function useDriveShare(
  env: DrivePreviewEnv,
  item: DriveItem,
  options: { readonly etag: string | null; readonly isOffline: boolean; readonly mimeType?: string | null },
) {
  const [busy, setBusy] = useState(false);
  const [progressState, setProgressState] = useState<{
    readonly item: DriveItem;
    readonly bytesWritten: number;
    readonly totalBytes: number;
  } | null>(null);
  // Keyed by item, so a failure on one photo doesn't follow the user to the next one.
  const [failure, setFailure] = useState<{ readonly itemId: string; readonly message: string } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setProgressState(null);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [item.id]);

  const share = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    const controller = new AbortController();
    abortRef.current = controller;
    let local: LocalDriveFile | null = null;
    try {
      const cached = await hasLocalDriveFile(env, item, { etag: options.etag });
      if (controller.signal.aborted) return;
      if (!cached && !options.isOffline) {
        setProgressState({
          item,
          bytesWritten: 0,
          totalBytes: item.size_bytes > 0 ? item.size_bytes : -1,
        });
      }
      local = await ensureLocalDriveFile(env, item, {
        ...options,
        signal: controller.signal,
        onProgress: (progress: DriveFileDownloadProgress) => {
          if (controller.signal.aborted) return;
          setProgressState((prev) => ({
            item,
            bytesWritten:
              prev && prev.item.id === item.id
                ? Math.max(prev.bytesWritten, progress.bytesWritten)
                : progress.bytesWritten,
            totalBytes:
              progress.totalBytes > 0
                ? progress.totalBytes
                : item.size_bytes > 0
                  ? item.size_bytes
                  : -1,
          }));
        },
      });
      setProgressState(null);
      if (controller.signal.aborted) return;
      if (!(await shareLocalFile(local.uri, item, options.mimeType))) {
        setFailure({ itemId: item.id, message: 'Sharing isn’t available on this device.' });
      }
    } catch (error) {
      if (controller.signal.aborted || error instanceof DriveShareCancelledError || isAbortLikeError(error)) {
        return;
      }
      setFailure({ itemId: item.id, message: describePreviewError(error) });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setProgressState(null);
      local?.cleanup?.();
      busyRef.current = false;
      setBusy(false);
    }
  }, [env, item, options]);
  const notice = failure && failure.itemId === item.id ? failure.message : null;
  return { share, busy, notice, progressState, cancel, clearNotice: () => setFailure(null) };
}
