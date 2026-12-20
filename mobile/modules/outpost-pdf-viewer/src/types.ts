import type { StyleProp, ViewStyle } from 'react-native';

export type PdfViewerErrorCode = 'unsupported_uri' | 'password_protected' | 'unreadable';

export interface PdfLoadEvent {
  pageCount: number;
}

export interface PdfPageChangeEvent {
  /** Zero-based page index now on screen. */
  page: number;
  pageCount: number;
}

export interface PdfErrorEvent {
  code: PdfViewerErrorCode;
  message: string;
}

export interface OutpostPdfViewerProps {
  /** Local `file://` (or `content://`) PDF. Remote URLs are rejected so viewing works offline. */
  uri: string | null;
  /** Zero-based page to show; swipes and pinch-zoom are handled natively. */
  page?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  onLoad?: (event: PdfLoadEvent) => void;
  onPageChange?: (event: PdfPageChangeEvent) => void;
  onError?: (event: PdfErrorEvent) => void;
}

export interface NativeOutpostPdfViewerProps {
  uri: string | null;
  page: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  onLoad?: (event: { nativeEvent: PdfLoadEvent }) => void;
  onPageChange?: (event: { nativeEvent: PdfPageChangeEvent }) => void;
  onError?: (event: { nativeEvent: PdfErrorEvent }) => void;
}
