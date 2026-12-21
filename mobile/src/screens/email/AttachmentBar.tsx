import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import { File } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import {
  Check,
  Eye,
  File as FileIcon,
  FileArchive,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileVideo,
  FolderInput,
  Paperclip,
  Share2,
  X,
} from 'lucide-react-native';
import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from '@/core/http';
import { openInAppLink } from '@/navigation';
import type { CacheStore } from '@/storage';
import { downloadScopedCacheFile } from '@/storage/scoped-cache-file';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import { DriveFolderPickerSheet } from '../drive/DriveSheets';
import type { DriveItem } from '../drive/drive-logic';
import { invalidateDriveQueries } from '../drive/drive-queries';
import {
  saveAllMailAttachmentsToDrive,
  saveMailPartToDrive,
} from './mail-drive-api';
import type { MailAttachmentMeta } from './mail-queries';

export const MAIL_SAVE_TO_DRIVE_MEMORY_KEY = 'mail-save-to-drive';

type SaveToDriveTarget =
  | { readonly kind: 'one'; readonly attachment: MailAttachmentMeta }
  | { readonly kind: 'all' };

export interface AttachmentBarProps {
  readonly messageId: string;
  readonly attachments: readonly MailAttachmentMeta[];
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly isOffline?: boolean;
  readonly onPreviewAttachment?: (attachment: MailAttachmentMeta) => Promise<void> | void;
  readonly onShareAttachment?: (attachment: MailAttachmentMeta) => Promise<void> | void;
  readonly onSavedToDrive?: (result: {
    readonly items: readonly DriveItem[];
    readonly folderId: string | null;
  }) => void;
  readonly onOpenInDrive?: (result: {
    readonly items: readonly DriveItem[];
    readonly folderId: string | null;
  }) => void;
  readonly testID?: string;
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb >= 100 ? Math.round(kb) : Math.round(kb * 10) / 10} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb >= 100 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
  }
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}

function sanitizeCacheFilename(messageId: string, attachment: MailAttachmentMeta): string {
  const base = (attachment.filename || `attachment-${attachment.part_id}`).trim();
  const safeBase = base.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'attachment';
  const safePrefix = `${messageId}_${attachment.part_id}`.replace(/[^A-Za-z0-9_-]+/g, '_');
  return `outpost_att_${safePrefix}_${safeBase}`;
}

function renderAttachmentIcon(att: MailAttachmentMeta, color: string) {
  const type = att.content_type.toLowerCase();
  const lowerName = att.filename.toLowerCase();
  if (type.startsWith('image/')) {
    return <FileImage size={16} color={color} strokeWidth={1.85} />;
  }
  if (type.startsWith('audio/')) {
    return <FileMusic size={16} color={color} strokeWidth={1.85} />;
  }
  if (type.startsWith('video/')) {
    return <FileVideo size={16} color={color} strokeWidth={1.85} />;
  }
  if (
    type.includes('spreadsheet') ||
    type.includes('excel') ||
    type === 'text/csv' ||
    lowerName.endsWith('.csv') ||
    lowerName.endsWith('.xlsx')
  ) {
    return <FileSpreadsheet size={16} color={color} strokeWidth={1.85} />;
  }
  if (
    type.includes('zip') ||
    type.includes('compressed') ||
    lowerName.endsWith('.zip') ||
    lowerName.endsWith('.gz')
  ) {
    return <FileArchive size={16} color={color} strokeWidth={1.85} />;
  }
  if (type === 'application/pdf' || type.startsWith('text/')) {
    return <FileText size={16} color={color} strokeWidth={1.85} />;
  }
  return <FileIcon size={16} color={color} strokeWidth={1.85} />;
}

/**
 * Per-message attachment strip for the Email reader:
 * - Renders non-inline attachments with filename, size, native Preview, OS Share (`expo-sharing`),
 *   and Save to Drive / Save all to Drive via `DriveFolderPickerSheet` (remembering last destination).
 * - `.zip` download-all and View raw source are permanently web-only.
 */
export function AttachmentBar({
  messageId,
  attachments,
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  instanceUrl,
  getAccessToken,
  isOffline = false,
  onPreviewAttachment,
  onShareAttachment,
  onSavedToDrive,
  onOpenInDrive,
  testID = 'attachment-bar',
}: AttachmentBarProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const automaticFileCache = mobileRuntime?.automaticFileCache;
  const automaticCacheDir = mobileRuntime?.storage?.layout.automaticCacheDir;

  const [busyPartId, setBusyPartId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [saveTarget, setSaveTarget] = useState<SaveToDriveTarget | null>(null);
  const [savingToDrive, setSavingToDrive] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveToast, setSaveToast] = useState<{
    readonly message: string;
    readonly items: readonly DriveItem[];
    readonly folderId: string | null;
  } | null>(null);

  // Ref-based in-flight guard stops same-frame double-taps before state disables the button.
  const savingToDriveRef = useRef(false);
  // One retry key per (messageId, target, folder) kept until confirmed success so closing
  // and reopening after a lost response reuses the key instead of saving a duplicate copy.
  const saveKeysRef = useRef<Map<string, string>>(new Map());

  const visibleAttachments = useMemo(
    () => attachments.filter((att) => !att.inline),
    [attachments],
  );

  const downloadToCache = useCallback(
    async (attachment: MailAttachmentMeta, inline: boolean): Promise<File> => {
      if (!instanceUrl) {
        throw new Error('Instance URL unavailable.');
      }
      const origin = new URL(normalizeInstanceUrl(instanceUrl)).origin;
      const partUrl =
        `${origin}/api/v1/mail/messages/${encodeURIComponent(messageId)}` +
        `/parts/${encodeURIComponent(attachment.part_id)}${inline ? '?disposition=inline' : ''}`;
      const token = getAccessToken ? await getAccessToken() : null;
      const headers: Record<string, string> = {
        [MOBILE_PROTOCOL_HEADER]: '1',
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const downloaded = await downloadScopedCacheFile({
        automaticCache: automaticFileCache,
        automaticCacheDir,
        subDir: 'mail-attachments',
        filename: sanitizeCacheFilename(messageId, attachment),
        url: partUrl,
        headers,
        streamToDisk: true,
        fallbackSizeBytes: attachment.size_bytes,
        mimeType: attachment.content_type || null,
      });
      return downloaded.file;
    },
    [automaticCacheDir, automaticFileCache, getAccessToken, instanceUrl, messageId],
  );

  const handlePreview = useCallback(
    async (attachment: MailAttachmentMeta) => {
      if (isOffline || busyPartId || savingToDrive) {
        return;
      }
      setBusyPartId(attachment.part_id);
      setStatusMessage(null);
      try {
        if (onPreviewAttachment) {
          await onPreviewAttachment(attachment);
          return;
        }
        const downloaded = await downloadToCache(attachment, true);
        const canPreview = await File.canPreview(downloaded, {
          mimeType: attachment.content_type || undefined,
        });
        if (canPreview) {
          await File.preview(downloaded, {
            title: attachment.filename || 'Attachment',
            mimeType: attachment.content_type || undefined,
          });
        } else if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(downloaded.uri, {
            mimeType: attachment.content_type || undefined,
            dialogTitle: attachment.filename || 'Attachment',
          });
        } else {
          setStatusMessage('No preview handler available on this device.');
        }
      } catch (err) {
        setStatusMessage(
          err instanceof Error ? err.message : 'Could not preview attachment.',
        );
      } finally {
        setBusyPartId(null);
      }
    },
    [busyPartId, downloadToCache, isOffline, onPreviewAttachment, savingToDrive],
  );

  const handleShare = useCallback(
    async (attachment: MailAttachmentMeta) => {
      if (isOffline || busyPartId || savingToDrive) {
        return;
      }
      setBusyPartId(attachment.part_id);
      setStatusMessage(null);
      try {
        if (onShareAttachment) {
          await onShareAttachment(attachment);
          return;
        }
        const downloaded = await downloadToCache(attachment, false);
        const available = await Sharing.isAvailableAsync();
        if (!available) {
          setStatusMessage('OS Share sheet is unavailable on this device.');
          return;
        }
        await Sharing.shareAsync(downloaded.uri, {
          mimeType: attachment.content_type || undefined,
          dialogTitle: attachment.filename || 'Share attachment',
        });
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : 'Could not share attachment.');
      } finally {
        setBusyPartId(null);
      }
    },
    [busyPartId, downloadToCache, isOffline, onShareAttachment, savingToDrive],
  );

  const handleOpenSaveToDrive = useCallback(
    (target: SaveToDriveTarget) => {
      if (isOffline || busyPartId || savingToDriveRef.current) {
        return;
      }
      if (!apiClient) {
        setStatusMessage('Drive is unavailable right now.');
        return;
      }
      setStatusMessage(null);
      setSaveError(null);
      setSaveToast(null);
      setSaveTarget(target);
    },
    [apiClient, busyPartId, isOffline],
  );

  const handleConfirmSaveToDrive = useCallback(
    async (folderId: string | null) => {
      if (!saveTarget || savingToDriveRef.current) {
        return;
      }
      if (isOffline || !apiClient) {
        setSaveError('Connect to save attachments to Drive.');
        return;
      }
      const targetSlot =
        saveTarget.kind === 'one' ? `part:${saveTarget.attachment.part_id}` : 'all';
      const slot = `${messageId}:${targetSlot}:${folderId ?? ''}`;
      let key = saveKeysRef.current.get(slot);
      if (!key) {
        key = newIdempotencyKey();
        saveKeysRef.current.set(slot, key);
      }
      savingToDriveRef.current = true;
      setSavingToDrive(true);
      setSaveError(null);
      try {
        const result =
          saveTarget.kind === 'one'
            ? await saveMailPartToDrive({
                apiClient,
                messageId,
                partId: saveTarget.attachment.part_id,
                folderId,
                idempotencyKey: key,
              })
            : await saveAllMailAttachmentsToDrive({
                apiClient,
                messageId,
                folderId,
                idempotencyKey: key,
              });
        const items = result.items ?? [];
        const notice =
          items.length === 1
            ? `Saved ${items[0]?.name || (saveTarget.kind === 'one' ? saveTarget.attachment.filename : 'attachment') || 'attachment'} to Drive.`
            : `Saved ${items.length} attachments to Drive.`;
        saveKeysRef.current.delete(slot);
        if (queryClient) {
          void invalidateDriveQueries(queryClient);
        }
        setSaveTarget(null);
        setSaveError(null);
        setSaveToast({ message: notice, items, folderId });
        onSavedToDrive?.({ items, folderId });
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : 'Could not save to Drive.');
      } finally {
        savingToDriveRef.current = false;
        setSavingToDrive(false);
      }
    },
    [apiClient, isOffline, messageId, onSavedToDrive, queryClient, saveTarget],
  );

  if (visibleAttachments.length === 0) {
    return null;
  }

  const actionsDisabled = isOffline || busyPartId !== null || savingToDrive;

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          borderTopColor: colors.borderHairline,
          paddingTop: spacing.sm,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <View style={styles.headerLeft}>
          <Paperclip size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
            {visibleAttachments.length === 1
              ? '1 attachment'
              : `${visibleAttachments.length} attachments`}
          </Text>
          {isOffline ? (
            <Text
              testID="attachment-offline-notice"
              style={[typography.caption, { color: colors.textMuted }]}
            >
              · Offline — connect to download or save
            </Text>
          ) : null}
        </View>
        {visibleAttachments.length > 1 ? (
          <Pressable
            testID="attachment-save-all-to-drive"
            disabled={actionsDisabled}
            onPress={() => handleOpenSaveToDrive({ kind: 'all' })}
            accessibilityRole="button"
            accessibilityState={{ disabled: actionsDisabled }}
            accessibilityLabel="Save all attachments to Drive"
            style={({ pressed }) => [
              styles.actionBtn,
              {
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                backgroundColor:
                  pressed && !actionsDisabled ? colors.bgHover : colors.bgSubtle,
                opacity: actionsDisabled ? 0.45 : 1,
              },
            ]}
          >
            <FolderInput size={14} color={colors.accentText} strokeWidth={1.85} />
            <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
              Save all to Drive
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.list}>
        {visibleAttachments.map((att) => {
          const disabled = actionsDisabled;
          const isBusy = busyPartId === att.part_id;
          return (
            <View
              key={att.id || att.part_id}
              testID={`attachment-row-${att.part_id}`}
              style={[
                styles.row,
                {
                  backgroundColor: colors.bgSubtle,
                  borderColor: colors.borderHairline,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <View style={styles.rowTop}>
                <View style={styles.iconWrap}>
                  {renderAttachmentIcon(att, colors.textSecondary)}
                </View>
                <View style={styles.metaCol}>
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, { color: colors.textPrimary, fontWeight: '500' }]}
                  >
                    {att.filename || 'Untitled attachment'}
                  </Text>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    {formatAttachmentSize(att.size_bytes)}
                    {isBusy ? ' · Loading…' : ''}
                  </Text>
                </View>
              </View>
              <View style={styles.actions}>
                <Pressable
                  testID={`attachment-preview-${att.part_id}`}
                  disabled={disabled}
                  onPress={() => void handlePreview(att)}
                  accessibilityRole="button"
                  accessibilityState={{ disabled }}
                  accessibilityLabel={`Preview ${att.filename || 'attachment'}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      backgroundColor:
                        pressed && !disabled ? colors.bgHover : colors.bgElevated,
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  <Eye size={14} color={colors.textPrimary} strokeWidth={1.85} />
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>Preview</Text>
                </Pressable>
                <Pressable
                  testID={`attachment-share-${att.part_id}`}
                  disabled={disabled}
                  onPress={() => void handleShare(att)}
                  accessibilityRole="button"
                  accessibilityState={{ disabled }}
                  accessibilityLabel={`Share ${att.filename || 'attachment'}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      backgroundColor:
                        pressed && !disabled ? colors.bgHover : colors.bgElevated,
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  <Share2 size={14} color={colors.textPrimary} strokeWidth={1.85} />
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>Share</Text>
                </Pressable>
                <Pressable
                  testID={`attachment-save-to-drive-${att.part_id}`}
                  disabled={disabled}
                  onPress={() => handleOpenSaveToDrive({ kind: 'one', attachment: att })}
                  accessibilityRole="button"
                  accessibilityState={{ disabled }}
                  accessibilityLabel={`Save ${att.filename || 'attachment'} to Drive`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      backgroundColor:
                        pressed && !disabled ? colors.bgHover : colors.bgElevated,
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  <FolderInput size={14} color={colors.accentText} strokeWidth={1.85} />
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>
                    Save to Drive
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })}
      </View>

      {saveToast ? (
        <View
          testID="attachment-save-toast"
          accessibilityLiveRegion="polite"
          style={[
            styles.saveToast,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Check size={14} color={colors.accentText} strokeWidth={2.2} />
          <Text
            style={[typography.caption, styles.saveToastText, { color: colors.textPrimary }]}
          >
            {saveToast.message}
          </Text>
          {onOpenInDrive || saveToast.items[0]?.id ? (
            <Pressable
              testID="attachment-save-toast-open"
              onPress={() => {
                if (onOpenInDrive) {
                  onOpenInDrive({
                    items: saveToast.items,
                    folderId: saveToast.folderId,
                  });
                  return;
                }
                const first = saveToast.items[0];
                if (first?.id) {
                  openInAppLink(`outpost-item://file/${encodeURIComponent(first.id)}`, {
                    label: first.name,
                  });
                }
              }}
              accessibilityRole="button"
              accessibilityLabel="Open in Drive"
              hitSlop={6}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Open in Drive
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="attachment-save-toast-dismiss"
            onPress={() => setSaveToast(null)}
            accessibilityRole="button"
            accessibilityLabel="Dismiss confirmation"
            hitSlop={8}
          >
            <X size={14} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}

      {statusMessage ? (
        <Text
          testID="attachment-status-message"
          style={[typography.caption, { color: colors.statusErr }]}
        >
          {statusMessage}
        </Text>
      ) : null}

      <DriveFolderPickerSheet
        visible={saveTarget !== null}
        title={
          saveTarget?.kind === 'all'
            ? 'Save all attachments to Drive'
            : `Save ${saveTarget?.attachment.filename || 'attachment'} to Drive`
        }
        confirmLabel="Save"
        apiClient={apiClient}
        cacheStore={cacheStore}
        rememberLastDestination
        memoryKey={MAIL_SAVE_TO_DRIVE_MEMORY_KEY}
        busy={savingToDrive}
        errorMessage={saveError}
        onConfirm={(folderId) => void handleConfirmSaveToDrive(folderId)}
        onDismiss={() => {
          if (!savingToDriveRef.current) {
            setSaveTarget(null);
            setSaveError(null);
          }
        }}
        testID="mail-save-to-drive-picker"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderTopWidth: 1,
    gap: 8,
    marginTop: 8,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    flexShrink: 1,
  },
  list: {
    gap: 6,
  },
  row: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  rowTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconWrap: {
    width: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  actionBtn: {
    minHeight: Math.min(36, designChromeMetrics.touchTargetMin),
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  saveToast: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  saveToastText: {
    flex: 1,
  },
});
