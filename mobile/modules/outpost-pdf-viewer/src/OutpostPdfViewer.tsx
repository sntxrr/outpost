import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import React, { useEffect } from 'react';

import type { NativeOutpostPdfViewerProps, OutpostPdfViewerProps } from './types';

function resolveNativePdfViewer(): React.ComponentType<NativeOutpostPdfViewerProps> | null {
  // The native module is registered on Android only (see expo-module.config.json); iOS
  // previews PDFs with expo-file-system's File.preview (QuickLook). requireNativeViewManager
  // alone is not enough: it can hand back a placeholder for an unregistered view.
  if (!requireOptionalNativeModule('OutpostPdfViewer')) return null;
  try {
    return requireNativeViewManager<NativeOutpostPdfViewerProps>('OutpostPdfViewer');
  } catch {
    return null;
  }
}

const NativePdfViewer = resolveNativePdfViewer();

export function isOutpostPdfViewerAvailable(): boolean {
  return NativePdfViewer !== null;
}

/** Only local files are accepted, so a PDF saved for offline use opens with no network. */
export function isLocalPdfUri(uri: string): boolean {
  return /^(file|content):\/\//i.test(uri);
}

/**
 * Android PDF viewer backed by `android.graphics.pdf.PdfRenderer`: pinch-zoom,
 * pan, double-tap zoom and swipe between pages, rendered from a local file.
 * Returns null where the native view is missing (iOS, web, Jest).
 */
export function OutpostPdfViewer({
  uri,
  page = 0,
  style,
  testID,
  onLoad,
  onPageChange,
  onError,
}: OutpostPdfViewerProps) {
  const rejected = uri !== null && !isLocalPdfUri(uri);
  useEffect(() => {
    if (rejected && NativePdfViewer) {
      onError?.({ code: 'unsupported_uri', message: 'Only PDFs saved on this device can be shown.' });
    }
  }, [rejected, uri, onError]);

  if (!NativePdfViewer) return null;
  return (
    <NativePdfViewer
      uri={rejected ? null : uri}
      page={Math.max(0, Math.trunc(page))}
      style={style}
      testID={testID}
      onLoad={onLoad ? (event) => onLoad(event.nativeEvent) : undefined}
      onPageChange={onPageChange ? (event) => onPageChange(event.nativeEvent) : undefined}
      onError={onError ? (event) => onError(event.nativeEvent) : undefined}
    />
  );
}
