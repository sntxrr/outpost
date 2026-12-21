import { FileText, WifiOff } from 'lucide-react-native';
import React, { useMemo } from 'react';
import { FlatList, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme';

import { formatDriveSize } from '../drive-logic';
import type { DrivePreviewRenderProps } from '../preview-host';
import { DrivePreviewNeedsConnectionError, parseDelimitedRows } from './drive-file-source';
import { describePreviewError, useDriveShare, useDriveText, useMetadataGate } from './preview-hooks';
import { useDrivePreviewEnv } from './preview-env';
import { PreviewButton, PreviewFrame, PreviewMessage } from './PreviewFrame';

/** Rows drawn when the server gave no cap. */
export const DEFAULT_TABLE_ROWS = 1000;
const CELL_WIDTH = 160;

export function truncationNotice(shownBytes: number, totalBytes: number | null | undefined): string {
  const total = typeof totalBytes === 'number' && totalBytes > 0 ? ` of ${formatDriveSize(totalBytes)}` : '';
  return `Showing the first ${formatDriveSize(shownBytes)}${total}. Share it to another app to see the whole file.`;
}

function delimiterFor(name: string, serverDelimiter: 'comma' | 'tab' | undefined): 'comma' | 'tab' {
  if (serverDelimiter) return serverDelimiter;
  return /\.tsv$/iu.test(name) ? 'tab' : 'comma';
}

/** Read-only text, code and CSV/TSV viewer. Long files show only their start. */
export function TextPreview({
  request,
  apiClient,
  isOffline,
  isAvailableOffline,
  itemActions,
  onClose,
  onOpenDetails,
  embedded = false,
  kind,
}: DrivePreviewRenderProps & { readonly kind: 'text' | 'table' }) {
  const { item } = request;
  const env = useDrivePreviewEnv();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const gate = useMetadataGate(env, apiClient, item, isOffline);
  const meta = gate.metadata.data;
  const text = useDriveText(env, item, {
    etag: gate.etag,
    isOffline,
    enabled: gate.ready,
    truncated: meta?.truncated,
    maxPreviewBytes: meta?.max_preview_bytes ?? null,
  });
  const share = useDriveShare(env, item, { etag: gate.etag, isOffline });

  const rowsCap = meta?.max_preview_rows && meta.max_preview_rows > 0 ? meta.max_preview_rows : DEFAULT_TABLE_ROWS;
  const rows = useMemo(
    () => (kind === 'table' && text.data ? parseDelimitedRows(text.data.text, delimiterFor(item.name, meta?.delimiter), rowsCap + 1) : null),
    [item.name, kind, meta?.delimiter, rowsCap, text.data],
  );
  const lines = useMemo(() => (kind === 'text' && text.data ? text.data.text.split(/\r?\n/u) : null), [kind, text.data]);
  const rowsCut = rows !== null && rows.length > rowsCap;
  const visibleRows = rows && rowsCut ? rows.slice(0, rowsCap) : rows;
  const columnCount = visibleRows ? Math.max(1, ...visibleRows.map((row) => row.length)) : 0;

  let notice: string | null = null;
  if (text.data?.truncated) {
    notice = truncationNotice(text.data.shownBytes, item.size_bytes);
  } else if (rowsCut) {
    notice = `Showing the first ${rowsCap.toLocaleString()} rows. Share it to another app to see them all.`;
  }

  let body: React.ReactNode;
  if (text.isError) {
    const offline = text.error instanceof DrivePreviewNeedsConnectionError;
    body = (
      <PreviewMessage
        testID="drive-text-error"
        icon={offline ? <WifiOff size={44} color={colors.textMuted} strokeWidth={1.4} /> : <FileText size={44} color={colors.textMuted} strokeWidth={1.4} />}
        title={offline ? 'Not saved on this device' : 'Couldn’t open this file'}
        detail={describePreviewError(text.error)}
        actions={offline ? null : <PreviewButton label="Try again" onPress={() => void text.refetch()} testID="drive-text-retry" />}
      />
    );
  } else if (!text.data) {
    body = <PreviewMessage testID="drive-text-loading" busy title="Loading…" />;
  } else if (visibleRows) {
    body = (
      <ScrollView horizontal testID="drive-table-scroll" contentContainerStyle={{ minWidth: '100%' }}>
        <FlatList
          removeClippedSubviews={false}
          testID="drive-table"
          data={visibleRows}
          keyExtractor={(_, index) => String(index)}
          initialNumToRender={40}
          renderItem={({ item: row, index }) => (
            <View
              testID={`drive-table-row-${index}`}
              style={[
                styles.row,
                { borderBottomColor: colors.borderHairline, backgroundColor: index === 0 ? colors.bgSubtle : undefined },
              ]}
            >
              {Array.from({ length: columnCount }, (_, column) => (
                <Text
                  key={column}
                  numberOfLines={3}
                  selectable
                  style={[
                    index === 0 ? typography.bodySemibold : typography.body,
                    styles.cell,
                    { color: colors.textPrimary, borderRightColor: colors.borderHairline, padding: spacing.sm },
                  ]}
                >
                  {row[column] ?? ''}
                </Text>
              ))}
            </View>
          )}
        />
      </ScrollView>
    );
  } else {
    const gutter = String(lines?.length ?? 1).length;
    body = (
      <FlatList
        removeClippedSubviews={false}
        testID="drive-text-lines"
        data={lines ?? []}
        keyExtractor={(_, index) => String(index)}
        initialNumToRender={60}
        contentContainerStyle={{ paddingVertical: spacing.md }}
        renderItem={({ item: line, index }) => (
          <View style={[styles.line, { paddingHorizontal: spacing.md }]}>
            <Text style={[typography.monoSmall, styles.gutter, { color: colors.textMuted, width: gutter * 9 + 8 }]}>{index + 1}</Text>
            <Text selectable style={[typography.monoSmall, styles.code, { color: colors.textPrimary }]}>
              {line.length > 0 ? line : ' '}
            </Text>
          </View>
        )}
      />
    );
  }

  return (
    <PreviewFrame
      item={item}
      onClose={onClose}
      onOpenDetails={onOpenDetails}
      onShare={share.share}
      shareBusy={share.busy}
      shareProgress={share.progressState}
      onCancelShare={share.cancel}
      isOffline={isOffline}
      isAvailableOffline={isAvailableOffline}
      itemActions={itemActions}
      notice={share.notice ?? notice}
      embedded={embedded}
      testID="drive-text-preview"
    >
      {body}
    </PreviewFrame>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  cell: {
    width: CELL_WIDTH,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  line: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  gutter: {
    textAlign: 'right',
    marginRight: 12,
  },
  code: {
    flex: 1,
  },
});
