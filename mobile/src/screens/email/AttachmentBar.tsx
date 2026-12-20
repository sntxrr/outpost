import { File } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import {
  Eye,
  File as FileIcon,
  FileArchive,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Paperclip,
  Share2,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalMobileRuntime } from '@/core';
import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from '@/core/http';
import { downloadScopedCacheFile } from '@/storage/scoped-cache-file';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import type { MailAttachmentMeta } from './mail-queries';

export interface AttachmentBarProps {
  readonly messageId: string;
  readonly attachments: readonly MailAttachmentMeta[];
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly isOffline?: boolean;
  readonly onPreviewAttachment?: (attachment: MailAttachmentMeta) => Promise<void> | void;
  readonly onShareAttachment?: (attachment: MailAttachmentMeta) => Promise<void> | void;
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
 * Per-message attachment strip for Wave 1 Email reader:
 * - Renders non-inline attachments with filename, size, native Preview, and OS Share (`expo-sharing`).
 * - Save to Drive arrives in Wave 3; `.zip` download-all and View raw source are permanently web-only.
 */
export function AttachmentBar({
  messageId,
  attachments,
  instanceUrl,
  getAccessToken,
  isOffline = false,
  onPreviewAttachment,
  onShareAttachment,
  testID = 'attachment-bar',
}: AttachmentBarProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const mobileRuntime = useOptionalMobileRuntime();
  const automaticFileCache = mobileRuntime?.automaticFileCache;
  const automaticCacheDir = mobileRuntime?.storage?.layout.automaticCacheDir;
  const [busyPartId, setBusyPartId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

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
      if (isOffline || busyPartId) {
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
    [busyPartId, downloadToCache, isOffline, onPreviewAttachment],
  );

  const handleShare = useCallback(
    async (attachment: MailAttachmentMeta) => {
      if (isOffline || busyPartId) {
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
    [busyPartId, downloadToCache, isOffline, onShareAttachment],
  );

  if (visibleAttachments.length === 0) {
    return null;
  }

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
            · Offline — connect to download
          </Text>
        ) : null}
      </View>

      <View style={styles.list}>
        {visibleAttachments.map((att) => {
          const disabled = isOffline || busyPartId !== null;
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
              </View>
            </View>
          );
        })}
      </View>

      {statusMessage ? (
        <Text
          testID="attachment-status-message"
          style={[typography.caption, { color: colors.statusErr }]}
        >
          {statusMessage}
        </Text>
      ) : null}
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
    flexWrap: 'wrap',
    gap: 6,
  },
  list: {
    gap: 6,
  },
  row: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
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
});
