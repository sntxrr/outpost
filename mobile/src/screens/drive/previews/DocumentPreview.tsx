import { FileText, WifiOff } from 'lucide-react-native';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { isOutpostPdfViewerAvailable, OutpostPdfViewer, type PdfErrorEvent } from '../../../../modules/outpost-pdf-viewer/src';
import { useTheme } from '@/theme';

import { describeDriveItem, type DriveItem } from '../drive-logic';
import type { DrivePreviewRenderProps } from '../preview-host';
import { DrivePreviewNeedsConnectionError } from './drive-file-source';
import {
  describePreviewError,
  previewLocalFileInOs,
  shareLocalFile,
  useDriveShare,
  useLocalDriveFile,
  useMetadataGate,
} from './preview-hooks';
import { useDrivePreviewEnv } from './preview-env';
import { mimeTypeForName } from './preview-kind';
import { PreviewButton, PreviewFrame, PreviewMessage } from './PreviewFrame';

type OsOpenState = 'idle' | 'opening' | 'previewed' | 'unsupported' | 'failed' | 'no-handler';

/**
 * Downloads (or finds offline) the whole file, then asks the OS whether it can show it:
 * Quick Look on iOS, `ACTION_VIEW` on Android. Office, iWork and unknown files, and PDFs
 * on iOS, all come through here. When the OS can’t, "Open in another app" offers the
 * share sheet instead.
 */
function useOsOpen(item: DriveItem, uri: string | null, mimeType: string | null, autoOpen: boolean) {
  const [state, setState] = useState<OsOpenState>('idle');
  const [busyShare, setBusyShare] = useState(false);
  const autoOpened = useRef<string | null>(null);

  const open = useCallback(async () => {
    if (!uri) return;
    setState('opening');
    setState(await previewLocalFileInOs(uri, item, mimeType));
  }, [item, mimeType, uri]);

  const openElsewhere = useCallback(async () => {
    if (!uri || busyShare) return;
    setBusyShare(true);
    try {
      if (!(await shareLocalFile(uri, item, mimeType))) {
        setState('no-handler');
      }
    } finally {
      setBusyShare(false);
    }
  }, [busyShare, item, mimeType, uri]);

  useEffect(() => {
    if (autoOpen && uri && autoOpened.current !== uri) {
      autoOpened.current = uri;
      void open();
    }
  }, [autoOpen, open, uri]);

  return { state, open, openElsewhere, busyShare };
}

interface DocumentPreviewProps extends DrivePreviewRenderProps {
  readonly kind: 'pdf' | 'native';
}

export function DocumentPreview({
  request,
  apiClient,
  isOffline,
  isAvailableOffline,
  itemActions,
  onClose,
  onOpenDetails,
  embedded = false,
  kind,
}: DocumentPreviewProps) {
  const { item } = request;
  const env = useDrivePreviewEnv();
  const { theme } = useTheme();
  const { colors } = theme;
  const gate = useMetadataGate(env, apiClient, item, isOffline);
  const mimeType = mimeTypeForName(item.name, gate.metadata.data?.media_type) ?? null;
  const local = useLocalDriveFile(env, item, { etag: gate.etag, isOffline, enabled: gate.ready, mimeType });
  const share = useDriveShare(env, item, { etag: gate.etag, isOffline, mimeType });
  const uri = local.data?.uri ?? null;

  const inAppPdf = kind === 'pdf' && Platform.OS === 'android' && isOutpostPdfViewerAvailable();
  const [pdfError, setPdfError] = useState<PdfErrorEvent | null>(null);
  const [page, setPage] = useState<{ page: number; pageCount: number } | null>(null);
  // Quick Look presents over the top view controller: wait until this Modal has finished
  // sliding in, or iOS drops the presentation.
  const [shown, setShown] = useState(false);
  const os = useOsOpen(item, uri, mimeType, !inAppPdf && shown);

  let body: React.ReactNode;
  if (local.isError) {
    const offline = local.error instanceof DrivePreviewNeedsConnectionError;
    body = (
      <PreviewMessage
        testID="drive-document-error"
        icon={offline ? <WifiOff size={44} color={colors.textMuted} strokeWidth={1.4} /> : <FileText size={44} color={colors.textMuted} strokeWidth={1.4} />}
        title={offline ? 'Not saved on this device' : 'Couldn’t open this file'}
        detail={describePreviewError(local.error)}
        actions={offline ? null : <PreviewButton label="Try again" onPress={() => void local.refetch()} testID="drive-document-retry" />}
      />
    );
  } else if (!uri) {
    body = <PreviewMessage testID="drive-document-loading" busy title={`Getting ${item.name} ready…`} detail={describeDriveItem(item)} />;
  } else if (inAppPdf && !pdfError) {
    body = (
      <OutpostPdfViewer
        testID="drive-pdf-viewer"
        uri={uri}
        style={styles.fill}
        onLoad={(event) => setPage({ page: 0, pageCount: event.pageCount })}
        onPageChange={(event) => setPage(event)}
        onError={setPdfError}
      />
    );
  } else {
    const passwordProtected = pdfError?.code === 'password_protected';
    const { state } = os;
    const title = passwordProtected
      ? 'This PDF is password-protected'
      : pdfError
        ? 'Couldn’t show this PDF here'
        : state === 'previewed'
          ? item.name
          : state === 'unsupported'
            ? 'No preview for this file on this device'
            : state === 'failed'
              ? 'Couldn’t open the preview'
              : state === 'no-handler'
                ? 'No app on this device can open this file'
                : `Opening ${item.name}…`;
    const detail =
      passwordProtected || pdfError || state === 'unsupported'
        ? 'Open it in another app that can read it.'
        : describeDriveItem(item);
    body = (
      <PreviewMessage
        testID="drive-document-card"
        busy={!pdfError && (state === 'opening' || state === 'idle')}
        icon={<FileText size={56} color={colors.textMuted} strokeWidth={1.4} />}
        title={title}
        detail={detail}
        actions={
          <>
            {state === 'previewed' || state === 'failed' ? (
              <PreviewButton
                primary
                label={state === 'failed' ? 'Open' : 'Open again'}
                onPress={() => void os.open()}
                testID="drive-document-open"
              />
            ) : null}
            <PreviewButton
              primary={state !== 'previewed' && state !== 'failed'}
              label="Open in another app"
              onPress={() => void os.openElsewhere()}
              busy={os.busyShare}
              testID="drive-document-open-elsewhere"
            />
          </>
        }
      />
    );
  }

  return (
    <PreviewFrame
      item={item}
      subtitle={inAppPdf && page && page.pageCount > 0 ? `Page ${page.page + 1} of ${page.pageCount}` : null}
      onClose={onClose}
      onOpenDetails={onOpenDetails}
      onShare={share.share}
      shareBusy={share.busy}
      shareProgress={share.progressState}
      onCancelShare={share.cancel}
      isOffline={isOffline}
      isAvailableOffline={isAvailableOffline}
      itemActions={itemActions}
      notice={share.notice}
      onShown={() => setShown(true)}
      embedded={embedded}
      testID="drive-document-preview"
    >
      <View style={styles.fill}>{body}</View>
    </PreviewFrame>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
});
