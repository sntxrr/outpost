import type { OutpostApiClient } from '@outpost/api-client';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime } from '@/core';
import { AnimatedProgressBar, SwipeDismissSheet, showToast } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import { formatDriveSize, type DriveItem } from './drive-logic';
import {
  DriveShareCancelledError,
  ensureLocalDriveFile,
  hasLocalDriveFile,
  isAbortLikeError,
  resolveAvailableOfflineUri,
  type DriveFileDownloadProgress,
  type LocalDriveFile,
} from './previews/drive-file-source';
import { useDrivePreviewEnv } from './previews/preview-env';
import { describePreviewError, shareLocalFile } from './previews/preview-hooks';

export interface DriveFileShareProgressState {
  readonly item: DriveItem;
  readonly bytesWritten: number;
  readonly totalBytes: number;
}

export interface UseDriveFileShareOptions {
  readonly isOffline: boolean;
  /** Optional API client used when online to fetch the latest ETag before serving a cached copy. */
  readonly apiClient?: OutpostApiClient | null;
  readonly onError?: (message: string) => void;
}

export interface DriveFileShareController {
  readonly busy: boolean;
  readonly progressState: DriveFileShareProgressState | null;
  readonly shareFile: (
    item: DriveItem,
    options?: { readonly etag?: string | null; readonly mimeType?: string | null },
  ) => Promise<boolean>;
  readonly cancel: () => void;
}

/**
 * Native OS Share (`expo-sharing`) for any Drive file: shares immediately when the file
 * is already cached locally (`Available Offline` or LRU cache), otherwise downloads on
 * demand with live progress & cancellation, and cleans up non-LRU temp files in `finally`.
 */
export function useDriveFileShare({
  isOffline,
  apiClient: apiClientProp,
  onError,
}: UseDriveFileShareOptions): DriveFileShareController {
  const coreRuntime = useOptionalCoreRuntime();
  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const env = useDrivePreviewEnv();
  const [busy, setBusy] = useState(false);
  const [progressState, setProgressState] = useState<DriveFileShareProgressState | null>(null);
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
  }, []);

  const reportError = useCallback(
    (message: string) => {
      if (onError) {
        onError(message);
      } else {
        showToast({ message, tone: 'error' });
      }
    },
    [onError],
  );

  const shareFile = useCallback(
    async (
      item: DriveItem,
      options?: { readonly etag?: string | null; readonly mimeType?: string | null },
    ): Promise<boolean> => {
      if (item.kind !== 'file' || busyRef.current) {
        return false;
      }
      busyRef.current = true;
      setBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;

      let local: LocalDriveFile | null = null;
      try {
        let etag = options?.etag ?? null;
        let mimeType = options?.mimeType ?? null;

        // When online without a caller-supplied ETag (e.g. list row ⋯, Details, bulk bar),
        // revalidate against `/metadata` before serving an LRU cached copy so stale bytes
        // are never shared. Available Offline copies open immediately without waiting.
        if (!etag && !isOffline && apiClient) {
          const offlineUri = await resolveAvailableOfflineUri(env, item.id);
          if (controller.signal.aborted) {
            return false;
          }
          if (!offlineUri) {
            try {
              const metaRes = await apiClient.GET('/api/v1/drive/items/{id}/metadata', {
                params: {
                  path: { id: item.id },
                  query: item.hidden ? { show_hidden: true } : undefined,
                },
                signal: controller.signal,
              });
              if (metaRes.response.ok && metaRes.data) {
                etag = metaRes.data.etag ?? null;
                if (!mimeType && metaRes.data.media_type) {
                  mimeType = metaRes.data.media_type;
                }
              }
            } catch (metaError) {
              if (controller.signal.aborted || isAbortLikeError(metaError)) {
                return false;
              }
              // Non-abort metadata errors fall through to `ensureLocalDriveFile`.
            }
          }
        }

        const cachedLocally = await hasLocalDriveFile(env, item, { etag });
        if (controller.signal.aborted) {
          return false;
        }
        if (!cachedLocally && !isOffline) {
          setProgressState({
            item,
            bytesWritten: 0,
            totalBytes: item.size_bytes > 0 ? item.size_bytes : -1,
          });
        }

        local = await ensureLocalDriveFile(env, item, {
          etag,
          isOffline,
          mimeType,
          signal: controller.signal,
          onProgress: (progress: DriveFileDownloadProgress) => {
            if (controller.signal.aborted) {
              return;
            }
            setProgressState((prev) => ({
              item,
              bytesWritten:
                prev && prev.item.id === item.id
                  ? Math.max(prev.bytesWritten, progress.bytesWritten)
                  : progress.bytesWritten,
              totalBytes: progress.totalBytes > 0 ? progress.totalBytes : item.size_bytes > 0 ? item.size_bytes : -1,
            }));
          },
        });

        // Clear progress sheet before opening the OS share sheet so iOS never stacks them.
        setProgressState(null);
        if (controller.signal.aborted) {
          return false;
        }

        const shared = await shareLocalFile(local.uri, item, mimeType);
        if (!shared) {
          reportError('Sharing isn’t available on this device.');
          return false;
        }
        return true;
      } catch (error) {
        if (controller.signal.aborted || error instanceof DriveShareCancelledError || isAbortLikeError(error)) {
          return false;
        }
        reportError(describePreviewError(error));
        return false;
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setProgressState(null);
        local?.cleanup?.();
        busyRef.current = false;
        setBusy(false);
      }
    },
    [apiClient, env, isOffline, reportError],
  );

  return { busy, progressState, shareFile, cancel };
}

let nextShareProgressSessionId = 1;

export interface DriveShareProgressSheetProps {
  readonly state: DriveFileShareProgressState | null;
  readonly onCancel: () => void;
  readonly testID?: string;
}

/**
 * Compact download-for-share progress sheet with live byte/percent feedback and Cancel.
 * Uses `useModal={false}` so it renders cleanly both over `DriveScreen` and inside
 * `PreviewFrame`'s full-screen `<Modal>` without nested native Modal issues on iOS.
 */
export function DriveShareProgressSheet({
  state,
  onCancel,
  testID = 'drive-share-progress-sheet',
}: DriveShareProgressSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const activeItemId = state?.item.id ?? null;
  const [sessionState, setSessionState] = useState<{
    readonly itemId: string | null;
    readonly sessionId: number;
  }>(() => ({
    itemId: activeItemId,
    sessionId: activeItemId !== null ? nextShareProgressSessionId++ : 0,
  }));
  if (sessionState.itemId !== activeItemId) {
    setSessionState({
      itemId: activeItemId,
      sessionId: activeItemId !== null ? nextShareProgressSessionId++ : sessionState.sessionId,
    });
  }

  const hasTotal = Boolean(state && state.totalBytes > 0);
  const fraction =
    state && hasTotal
      ? Math.max(0, Math.min(1, state.bytesWritten / state.totalBytes))
      : null;
  const percent = fraction !== null ? Math.round(fraction * 100) : null;
  const progressText = state
    ? hasTotal
      ? `${formatDriveSize(state.bytesWritten)} of ${formatDriveSize(state.totalBytes)} · ${percent}%`
      : state.bytesWritten > 0
        ? `Downloaded ${formatDriveSize(state.bytesWritten)}…`
        : 'Starting download…'
    : '';

  return (
    <SwipeDismissSheet
      visible={state !== null}
      onDismiss={onCancel}
      useModal={false}
      tabletMaxWidth={400}
      backdropAccessibilityLabel="Cancel download"
      testID={testID}
    >
      {state ? (
        <View style={{ padding: spacing.lg, gap: spacing.md }}>
          <View style={styles.headerRow}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text
              numberOfLines={1}
              style={[typography.bodySemibold, styles.flex, { color: colors.textPrimary }]}
            >
              {`Preparing “${state.item.name}”…`}
            </Text>
          </View>

          {fraction !== null ? (
            <AnimatedProgressBar
              testID="drive-share-progress-bar"
              progress={fraction}
              resetKey={sessionState.sessionId}
              height={6}
              trackColor={colors.bgSubtle}
              fillColor={colors.accent}
              borderRadius={radii.pill}
              accessibilityLabel={`Download progress for ${state.item.name}`}
            />
          ) : (
            <View
              style={[
                styles.track,
                { backgroundColor: colors.bgSubtle, borderRadius: radii.pill },
              ]}
            />
          )}

          <Text
            testID="drive-share-progress-label"
            style={[typography.caption, { color: colors.textSecondary }]}
          >
            {progressText}
          </Text>

          <Pressable
            testID="drive-share-progress-cancel"
            onPress={onCancel}
            accessibilityRole="button"
            accessibilityLabel="Cancel download"
            style={({ pressed }) => [
              styles.cancelButton,
              {
                borderRadius: radii.sm,
                borderColor: colors.borderStrong,
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  track: {
    height: 6,
    overflow: 'hidden',
  },
  cancelButton: {
    minHeight: chromeMetrics.touchTargetMin,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
